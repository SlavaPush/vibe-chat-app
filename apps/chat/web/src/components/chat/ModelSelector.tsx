import type { ModelChoice, ModelProfile } from '@/api/types'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { modelChoices, textModelOptions } from '@/store/conversations'

interface ModelSelectorProps {
  models: ModelProfile[]
  value: ModelChoice
  pending?: string
  onChange: (value: ModelChoice) => void
}

export function ModelSelector({ models, value, pending = '', onChange }: ModelSelectorProps) {
  const textModels = textModelOptions(models)
  const choices = modelChoices(models)

  return (
    <div className="flex min-w-0 flex-1 items-center gap-2 md:flex-none">
      <Label htmlFor="model-select" className="sr-only md:not-sr-only">
        Модель
      </Label>
      <Select
        value={pending || value}
        onValueChange={(next) => {
          const choice = choices.find((item) => item === next)
          if (choice) onChange(choice)
        }}
      >
        <SelectTrigger id="model-select" className="w-full min-w-0 md:w-56" aria-describedby="model-select-hint">
          <SelectValue>{pending ? 'Авто' : undefined}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="auto">Авто</SelectItem>
          <SelectGroup>
            <SelectLabel>Текстовые модели</SelectLabel>
            {textModels.map((model) => (
              <SelectItem key={model.value} value={model.value}>
                {model.label}
              </SelectItem>
            ))}
          </SelectGroup>
          <SelectGroup>
            <SelectLabel>Изображения</SelectLabel>
            <SelectItem value="image">Генерация изображения</SelectItem>
          </SelectGroup>
        </SelectContent>
      </Select>
      <span id="model-select-hint" className="sr-only">
        Уровень усилий выбирает сервер
      </span>
    </div>
  )
}
